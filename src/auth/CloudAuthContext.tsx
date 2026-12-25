import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { CloudAuthUserDTO, FirebaseWebConfigDTO, GuestSessionInfoDTO } from '../domain/apiTypes';
import {
  ApiHttpError,
  createCloudSession,
  endGuestSession,
  getCloudAuthConfig,
  logoutCloudAuthSession,
  setApiAuthTokenProvider,
  startGuestSession,
  subscribeGuestSessionEnded,
} from '../api/client';
import { isPdfPreviewAuthTransitioning, setPdfPreviewAuthTransitioning } from '../components/PdfAnchorPreview';
import { markProjectHubEnteredInSession } from '../domain/kineticReliefState';
import {
  clearGuestBrowserState,
  consumeGuestNotice,
  createGuestBroadcastBridge,
  isGuestToken,
  readGuestToken,
  setGuestDocumentAttribute,
  writeGuestToken,
  type GuestBroadcastBridge,
  type GuestNoticeKind,
} from './guestSession';
import {
  AuthRetryGateScreen,
  GuestClearingScreen,
  WelcomeGate,
  type GuestClearErrorKind,
} from './WelcomeGate';

export interface CloudAuthContextValue {
  ready: boolean;
  enabled: boolean;
  user: CloudAuthUserDTO | null;
  isGuest: boolean;
  guestEntryEnabled: boolean;
  guestInfo: GuestSessionInfoDTO | null;
  guestNotice: GuestNoticeKind | null;
  guestErrorCode: string | null;
  guestErrorMessage: string | null;
  configError: string | null;
  guestRestoreError: string | null;
  retryingAuth: boolean;
  authError: string | null;
  signingIn: boolean;
  startingGuest: boolean;
  clearingGuest: boolean;
  clearGuestError: string | null;
  clearGuestErrorKind: GuestClearErrorKind | null;
  popupBlockedOrEmbedded: boolean;
  signInWithGoogle: () => Promise<void>;
  startGuest: () => Promise<void>;
  requestGuestExit: () => Promise<void>;
  retryGuestExit: () => Promise<void>;
  retryConfigLoad: () => void;
  retryGuestRestore: () => Promise<void>;
  cancelGuestExit: () => void;
  dismissGuestNotice: () => void;
  signOut: () => Promise<void>;
}

const DEFAULT_LOCAL_CONTEXT: CloudAuthContextValue = {
  ready: true,
  enabled: false,
  user: null,
  isGuest: false,
  guestEntryEnabled: false,
  guestInfo: null,
  guestNotice: null,
  guestErrorCode: null,
  guestErrorMessage: null,
  configError: null,
  guestRestoreError: null,
  retryingAuth: false,
  authError: null,
  signingIn: false,
  startingGuest: false,
  clearingGuest: false,
  clearGuestError: null,
  clearGuestErrorKind: null,
  popupBlockedOrEmbedded: false,
  signInWithGoogle: async () => {},
  startGuest: async () => {},
  requestGuestExit: async () => {},
  retryGuestExit: async () => {},
  retryConfigLoad: () => {},
  retryGuestRestore: async () => {},
  cancelGuestExit: () => {},
  dismissGuestNotice: () => {},
  signOut: async () => {},
};

const POPUP_FALLBACK_CODES = new Set([
  'auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/unauthorized-domain',
]);
const CloudAuthContext = createContext<CloudAuthContextValue>(DEFAULT_LOCAL_CONTEXT);
export function useCloudAuth(): CloudAuthContextValue { return useContext(CloudAuthContext); }

interface FirebaseAuthLike {
  currentUser: {
    uid: string; email: string | null; displayName: string | null; photoURL: string | null;
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  } | null;
}

interface FirebaseAuthModuleLike {
  GoogleAuthProvider: typeof import('firebase/auth').GoogleAuthProvider;
  signInWithPopup: typeof import('firebase/auth').signInWithPopup;
  signOut: typeof import('firebase/auth').signOut;
}

const getStandaloneAuthUrl = () => {
  if (typeof window === 'undefined') return 'https://fieldnotes-ai.cloud.run';
  const u = new URL(window.location.href);
  if (u.hostname === '127.0.0.1') u.hostname = 'localhost';
  return u.toString();
};

const navigateToWelcomeRoot = () => {
  if (typeof window !== 'undefined' && typeof window.location?.replace === 'function') {
    window.location.replace('/');
  }
};

const resetBrowserUrlToRoot = () => {
  try {
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
      window.history.replaceState(null, '', '/');
    }
  } catch { /* ignore history errors */ }
};

function isValidFirebaseWebConfig(cfg: unknown): cfg is FirebaseWebConfigDTO {
  if (!cfg || typeof cfg !== 'object') return false;
  const p = cfg as Record<string, unknown>;
  return (
    typeof p.apiKey === 'string' && p.apiKey.trim().length > 0 &&
    typeof p.authDomain === 'string' && p.authDomain.trim().length > 0 &&
    typeof p.projectId === 'string' && p.projectId.trim().length > 0 &&
    typeof p.appId === 'string' && p.appId.trim().length > 0
  );
}

export type GuestRestoreResponseOutcome = 'active' | 'ended' | 'ambiguous';

/**
 * Strictly classifies a guest-Bearer `GET /api/auth/config` payload so incomplete
 * or malformed responses (e.g. `{ mode: 'firebase' }` missing `user`) are NEVER
 * mistaken for confirmed session termination (P1-2).
 */
export function classifyGuestRestoreConfigResponse(guestCfg: unknown): GuestRestoreResponseOutcome {
  if (!guestCfg || typeof guestCfg !== 'object' || Array.isArray(guestCfg)) {
    return 'ambiguous';
  }
  const obj = guestCfg as Record<string, unknown>;
  if (obj.mode !== 'firebase') {
    return 'ambiguous';
  }
  if (!Object.prototype.hasOwnProperty.call(obj, 'user')) {
    return 'ambiguous';
  }
  const userVal = obj.user;
  if (userVal === null) {
    return 'ended';
  }
  if (
    typeof userVal === 'object' &&
    !Array.isArray(userVal) &&
    (userVal as Record<string, unknown>).isGuest === true &&
    typeof (userVal as Record<string, unknown>).uid === 'string' &&
    ((userVal as Record<string, unknown>).uid as string).trim().length > 0
  ) {
    return 'active';
  }
  return 'ambiguous';
}

/**
 * Only an explicit `GUEST_SESSION_ENDED` 401 confirms guest termination.
 * Generic 401s (e.g. `AUTH_REQUIRED`) or other errors stay behind the retry gate (P1-2).
 */
export function isDefinitiveGuestTerminationError(err: unknown): boolean {
  if (!(err instanceof ApiHttpError)) return false;
  return err.status === 401 && err.errorCode === 'GUEST_SESSION_ENDED';
}

export const CloudAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [user, setUser] = useState<CloudAuthUserDTO | null>(null);
  const [guestEntryEnabled, setGuestEntryEnabled] = useState(true);
  const [guestInfo, setGuestInfo] = useState<GuestSessionInfoDTO | null>(null);
  const [guestNotice, setGuestNotice] = useState<GuestNoticeKind | null>(() => consumeGuestNotice());
  const [guestErrorCode, setGuestErrorCode] = useState<string | null>(null);
  const [guestErrorMessage, setGuestErrorMessage] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [guestRestoreError, setGuestRestoreError] = useState<string | null>(null);
  const [retryingAuth, setRetryingAuth] = useState(false);
  const [configAttemptSeq, setConfigAttemptSeq] = useState(0);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [startingGuest, setStartingGuest] = useState(false);
  const [clearingGuest, setClearingGuest] = useState(false);
  const [clearGuestError, setClearGuestError] = useState<string | null>(null);
  const [clearGuestErrorKind, setClearGuestErrorKind] = useState<GuestClearErrorKind | null>(null);
  const [clearAttemptSeq, setClearAttemptSeq] = useState(0);
  const [popupBlockedOrEmbedded, setPopupBlockedOrEmbedded] = useState(false);

  const firebaseAuthRef = useRef<FirebaseAuthLike | null>(null);
  const firebaseAuthModRef = useRef<FirebaseAuthModuleLike | null>(null);
  const firebaseConfigRef = useRef<FirebaseWebConfigDTO | null>(null);
  const guestTokenRef = useRef<string | null>(null);
  const broadcastBridgeRef = useRef<GuestBroadcastBridge | null>(null);
  const isGuestRef = useRef(false);
  const authOpSeqRef = useRef(0);
  const sessionSyncAbortRef = useRef<AbortController | null>(null);
  const lastUidRef = useRef<string | null>(null);
  const dispatchedClearSeqRef = useRef(0);

  const isGuest = Boolean(user?.isGuest);
  isGuestRef.current = isGuest;

  useEffect(() => {
    setGuestDocumentAttribute(isGuest);
    return () => {
      if (isGuest) setGuestDocumentAttribute(false);
    };
  }, [isGuest]);

  const applyGuestSession = useCallback((token: string, guestUser: CloudAuthUserDTO, info: GuestSessionInfoDTO | null) => {
    guestTokenRef.current = token;
    writeGuestToken(token);
    lastUidRef.current = guestUser.uid;
    setGuestDocumentAttribute(true);
    const capturedToken = token;
    setApiAuthTokenProvider(() =>
      guestTokenRef.current !== capturedToken
        ? Promise.reject(new Error('Stale guest token provider invalidated.'))
        : Promise.resolve(capturedToken),
    );
    setAuthError(null);
    setConfigError(null);
    setGuestRestoreError(null);
    setGuestErrorCode(null);
    setGuestErrorMessage(null);
    setGuestNotice(null);
    setClearingGuest(false);
    setClearGuestError(null);
    setClearGuestErrorKind(null);
    setGuestInfo(info);
    setUser({ ...guestUser, isGuest: true });
  }, []);

  const handleForcedGuestEnd = useCallback((
    reason: GuestNoticeKind,
    opts: { shouldBroadcast: boolean; shouldReload: boolean; endedToken?: string | null },
  ) => {
    const activeToken = guestTokenRef.current ?? readGuestToken();
    const endedToken = isGuestToken(opts.endedToken) ? opts.endedToken : null;

    // Ignore broadcasts targeting a different, unrelated guest session (P1-3).
    if (!opts.shouldBroadcast && endedToken && activeToken && activeToken !== endedToken) {
      return;
    }
    if (!activeToken && !endedToken && !isGuestRef.current) {
      return;
    }

    const tokenToBroadcast = endedToken ?? activeToken ?? undefined;
    authOpSeqRef.current += 1;
    sessionSyncAbortRef.current?.abort();
    guestTokenRef.current = null;
    lastUidRef.current = null;
    if (opts.shouldBroadcast) {
      broadcastBridgeRef.current?.broadcastSessionEnded(reason, tokenToBroadcast);
    }
    clearGuestBrowserState({ keepNotice: reason });
    setGuestDocumentAttribute(false);
    setApiAuthTokenProvider(null);
    setGuestInfo(null);
    setGuestRestoreError(null);
    setClearingGuest(false);
    setClearGuestError(null);
    setClearGuestErrorKind(null);
    setGuestNotice(reason);
    setUser(null);
    setReady(true);
    setPdfPreviewAuthTransitioning(false);
    if (opts.shouldReload) {
      navigateToWelcomeRoot();
    } else {
      resetBrowserUrlToRoot();
    }
  }, []);

  useEffect(() => {
    const bridge = createGuestBroadcastBridge({
      getToken: () => guestTokenRef.current ?? readGuestToken(),
      onSessionEnded: (reason, endedToken) => {
        const currentToken = guestTokenRef.current ?? readGuestToken();
        if (endedToken && currentToken && currentToken !== endedToken) return;
        if (!currentToken && !isGuestRef.current) return;
        // Synchronously clear this sibling tab's token, flag, and drafts and transition
        // to the ended notice with zero extra API requests (P1-3).
        handleForcedGuestEnd(reason, { shouldBroadcast: false, shouldReload: false, endedToken });
      },
    });
    broadcastBridgeRef.current = bridge;

    const unsubscribeEnded = subscribeGuestSessionEnded(() => {
      const currentToken = guestTokenRef.current ?? readGuestToken();
      handleForcedGuestEnd('ended', { shouldBroadcast: true, shouldReload: false, endedToken: currentToken });
    });

    return () => {
      unsubscribeEnded();
      bridge.close();
      broadcastBridgeRef.current = null;
    };
  }, [handleForcedGuestEnd]);

  const restoreGuestToken = useCallback(async (
    candidateToken: string,
    mySeq: number,
    signal: AbortSignal,
    isCancelled: () => boolean,
  ): Promise<'restored' | 'ended' | 'retryable_error' | 'aborted'> => {
    try {
      const guestCfg = await getCloudAuthConfig({ signal, token: candidateToken });
      if (isCancelled() || authOpSeqRef.current !== mySeq) return 'aborted';
      const outcome = classifyGuestRestoreConfigResponse(guestCfg);
      if (outcome === 'ambiguous') {
        // Incomplete/malformed response (e.g. missing `user` field) -> indeterminate:
        // preserve token & drafts, show retry gate, NEVER broadcast session_ended (P1-2).
        guestTokenRef.current = candidateToken;
        setGuestRestoreError('Unable to verify guest session.');
        setPdfPreviewAuthTransitioning(false);
        setReady(true);
        return 'retryable_error';
      }
      if (typeof guestCfg.guestEntryEnabled === 'boolean') {
        setGuestEntryEnabled(guestCfg.guestEntryEnabled);
      }
      if (outcome === 'active' && guestCfg.user?.isGuest) {
        applyGuestSession(candidateToken, guestCfg.user, guestCfg.guest ?? null);
        setPdfPreviewAuthTransitioning(false);
        setReady(true);
        return 'restored';
      }
      // Definitive server response: valid cloud config with explicit `user: null` -> session truly ended (P1-2 & P1-3).
      handleForcedGuestEnd('ended', { shouldBroadcast: true, shouldReload: false, endedToken: candidateToken });
      return 'ended';
    } catch (err) {
      if (isCancelled() || authOpSeqRef.current !== mySeq) return 'aborted';
      if ((err as { name?: string } | null)?.name === 'AbortError') return 'aborted';
      if (isDefinitiveGuestTerminationError(err)) {
        handleForcedGuestEnd('ended', { shouldBroadcast: true, shouldReload: false, endedToken: candidateToken });
        return 'ended';
      }
      // Indeterminate 5xx / network failure: preserve guest token and ALL drafts, show retry gate (P1-2).
      guestTokenRef.current = candidateToken;
      setGuestRestoreError(err instanceof Error ? err.message : 'Unable to verify guest session.');
      setPdfPreviewAuthTransitioning(false);
      setReady(true);
      return 'retryable_error';
    }
  }, [applyGuestSession, handleForcedGuestEnd]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribeAuth: (() => void) | null = null;
    const isCancelled = () => cancelled;
    const resetLocalMode = () => {
      if (cancelled) return;
      setEnabled(false);
      setGuestEntryEnabled(false);
      setGuestInfo(null);
      setUser(null);
      setConfigError(null);
      setGuestRestoreError(null);
      guestTokenRef.current = null;
      setGuestDocumentAttribute(false);
      setApiAuthTokenProvider(null);
      setRetryingAuth(false);
      setReady(true);
    };
    const failClosedConfig = (message: string) => {
      if (cancelled) return;
      // Fail CLOSED on 5xx / network / malformed config: NEVER fall back to local mode (P1-1).
      setEnabled(true);
      setUser(null);
      setGuestInfo(null);
      setApiAuthTokenProvider(null);
      setConfigError(message);
      setRetryingAuth(false);
      setReady(true);
    };
    try {
      if (typeof window !== 'undefined' && window.self !== window.top) setPopupBlockedOrEmbedded(true);
    } catch {
      setPopupBlockedOrEmbedded(true);
    }

    (async () => {
      try {
        const cfg = await getCloudAuthConfig();
        if (cancelled) return;
        if (!cfg || typeof cfg !== 'object') {
          return failClosedConfig('Received malformed authentication configuration.');
        }
        if (cfg.mode === 'local') {
          return resetLocalMode();
        }
        if (cfg.mode !== 'firebase' || !isValidFirebaseWebConfig(cfg.firebaseConfig)) {
          return failClosedConfig('Cloud authentication configuration is incomplete or unavailable.');
        }
        setConfigError(null);
        setRetryingAuth(false);
        setEnabled(true);
        setGuestEntryEnabled(cfg.guestEntryEnabled !== false);
        firebaseConfigRef.current = cfg.firebaseConfig;
        const [{ getApps, initializeApp }, fbAuthMod] = await Promise.all([
          import('firebase/app'),
          import('firebase/auth'),
        ]);
        if (cancelled) return;
        firebaseAuthModRef.current = {
          GoogleAuthProvider: fbAuthMod.GoogleAuthProvider,
          signInWithPopup: fbAuthMod.signInWithPopup,
          signOut: fbAuthMod.signOut,
        };
        const app = getApps().length > 0 ? getApps()[0]! : initializeApp(cfg.firebaseConfig);
        const auth = fbAuthMod.getAuth(app);
        firebaseAuthRef.current = auth as unknown as FirebaseAuthLike;

        unsubscribeAuth = fbAuthMod.onAuthStateChanged(auth, async (fbUser) => {
          if (cancelled) return;
          const mySeq = ++authOpSeqRef.current;
          sessionSyncAbortRef.current?.abort();
          const syncController = new AbortController();
          sessionSyncAbortRef.current = syncController;

          if (!fbUser) {
            // Do NOT wipe an active guest session when Firebase reports null.
            let candidateToken = guestTokenRef.current ?? readGuestToken();
            if (!candidateToken && broadcastBridgeRef.current?.available) {
              const siblingToken = await broadcastBridgeRef.current.requestTokenFromSiblings(120);
              if (cancelled || authOpSeqRef.current !== mySeq) return;
              if (isGuestToken(siblingToken)) {
                candidateToken = siblingToken;
              }
            }

            if (candidateToken) {
              await restoreGuestToken(candidateToken, mySeq, syncController.signal, isCancelled);
              return;
            }

            lastUidRef.current = null;
            setPdfPreviewAuthTransitioning(true);
            setApiAuthTokenProvider(null);
            setGuestInfo(null);
            setGuestRestoreError(null);
            setUser(null);
            setReady(true);
            if (authOpSeqRef.current === mySeq) setPdfPreviewAuthTransitioning(false);
            return;
          }

          if (isPdfPreviewAuthTransitioning() || (lastUidRef.current !== null && lastUidRef.current !== fbUser.uid)) {
            setPdfPreviewAuthTransitioning(true);
            setApiAuthTokenProvider(null);
          }
          lastUidRef.current = fbUser.uid;
          const previousGuestToken = guestTokenRef.current ?? readGuestToken();
          try {
            const token = await fbUser.getIdToken();
            if (cancelled || authOpSeqRef.current !== mySeq) return;
            await createCloudSession(token, previousGuestToken, { signal: syncController.signal });
            if (cancelled || authOpSeqRef.current !== mySeq) return;
            if (previousGuestToken) {
              broadcastBridgeRef.current?.broadcastSessionEnded('cleared', previousGuestToken);
              guestTokenRef.current = null;
              clearGuestBrowserState();
              setGuestDocumentAttribute(false);
              setGuestInfo(null);
              setGuestRestoreError(null);
              setGuestNotice(null);
            }
            setApiAuthTokenProvider(() =>
              authOpSeqRef.current !== mySeq ? Promise.reject(new Error('Stale auth token provider invalidated.')) : fbUser.getIdToken(),
            );
            setAuthError(null);
            setGuestErrorCode(null);
            setGuestErrorMessage(null);
            setUser({ uid: fbUser.uid, email: fbUser.email, displayName: fbUser.displayName, photoURL: fbUser.photoURL, isGuest: false });
          } catch (err) {
            if (cancelled || authOpSeqRef.current !== mySeq) return;
            setApiAuthTokenProvider(null);
            setAuthError(err instanceof Error ? err.message : 'Sign-in verification failed.');
            setUser(null);
          } finally {
            if (authOpSeqRef.current === mySeq) {
              setPdfPreviewAuthTransitioning(false);
              if (!cancelled) setReady(true);
            }
          }
        });
      } catch (err) {
        failClosedConfig(err instanceof Error ? err.message : 'Unable to load authentication configuration.');
      }
    })();
    return () => {
      cancelled = true;
      authOpSeqRef.current += 1;
      sessionSyncAbortRef.current?.abort();
      unsubscribeAuth?.();
    };
  }, [applyGuestSession, configAttemptSeq, restoreGuestToken]);

  const retryConfigLoad = useCallback(() => {
    setRetryingAuth(true);
    setConfigAttemptSeq((n) => n + 1);
  }, []);

  const retryGuestRestore = useCallback(async () => {
    const candidateToken = guestTokenRef.current ?? readGuestToken();
    if (!candidateToken) {
      setGuestRestoreError(null);
      return;
    }
    const mySeq = ++authOpSeqRef.current;
    sessionSyncAbortRef.current?.abort();
    const ctrl = new AbortController();
    sessionSyncAbortRef.current = ctrl;
    setRetryingAuth(true);
    try {
      await restoreGuestToken(candidateToken, mySeq, ctrl.signal, () => false);
    } finally {
      if (authOpSeqRef.current === mySeq) {
        setRetryingAuth(false);
      }
    }
  }, [restoreGuestToken]);

  // Keep signInWithGoogle free of any preceding network await so Safari allows the popup
  // both from WelcomeGate and from GuestExitConfirmModal ("Sign in with Google instead").
  const signInWithGoogle = useCallback(async () => {
    if (typeof window !== 'undefined' && new URL(window.location.href).hostname === '127.0.0.1') {
      window.location.replace(getStandaloneAuthUrl());
      return;
    }
    const auth = firebaseAuthRef.current;
    if (!auth) return;
    setSigningIn(true);
    setAuthError(null);
    try {
      const mod = firebaseAuthModRef.current ?? (await import('firebase/auth'));
      const provider = new mod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await mod.signInWithPopup(auth as Parameters<typeof mod.signInWithPopup>[0], provider);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? '';
      if (POPUP_FALLBACK_CODES.has(code)) setPopupBlockedOrEmbedded(true);
      setAuthError(
        code === 'auth/unauthorized-domain'
          ? 'Domain authorization is propagating (~60s). Please reload and retry.'
          : err instanceof Error ? err.message : 'Google Sign-In failed.',
      );
    } finally {
      setSigningIn(false);
    }
  }, []);

  const startGuest = useCallback(async () => {
    setStartingGuest(true);
    setAuthError(null);
    setGuestErrorCode(null);
    setGuestErrorMessage(null);
    try {
      const res = await startGuestSession();
      markProjectHubEnteredInSession();
      applyGuestSession(res.token, res.user, res.guest);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        setGuestErrorCode(err.errorCode ?? null);
        setGuestErrorMessage(err.message);
        if (err.errorCode === 'GUEST_DISABLED') {
          setGuestEntryEnabled(false);
        }
      } else {
        setGuestErrorMessage(err instanceof Error ? err.message : 'Unable to start guest visit.');
      }
    } finally {
      setStartingGuest(false);
    }
  }, [applyGuestSession]);

  // Two-phase exit (P2-2): first commit clearingGuest=true so React unmounts the workspace
  // (closing EventSource/SSE & header) and mounts GuestClearingScreen; then dispatch the
  // idempotent POST /api/auth/guest/end from this effect after commit.
  useEffect(() => {
    if (!clearingGuest || clearAttemptSeq <= 0 || dispatchedClearSeqRef.current === clearAttemptSeq) {
      return;
    }
    dispatchedClearSeqRef.current = clearAttemptSeq;
    const myClearSeq = clearAttemptSeq;
    const token = guestTokenRef.current ?? readGuestToken();

    if (!token) {
      clearGuestBrowserState({ keepNotice: 'cleared' });
      setGuestDocumentAttribute(false);
      setApiAuthTokenProvider(null);
      setGuestInfo(null);
      setClearingGuest(false);
      setClearGuestError(null);
      setClearGuestErrorKind(null);
      setGuestNotice('cleared');
      setUser(null);
      navigateToWelcomeRoot();
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const res = await endGuestSession(token);
        if (cancelled || dispatchedClearSeqRef.current !== myClearSeq) return;
        if (!res?.ok) {
          throw new Error('Guest session clearing was not confirmed.');
        }
        broadcastBridgeRef.current?.broadcastSessionEnded('cleared', token);
        guestTokenRef.current = null;
        lastUidRef.current = null;
        clearGuestBrowserState({ keepNotice: 'cleared' });
        setGuestDocumentAttribute(false);
        setApiAuthTokenProvider(null);
        setGuestInfo(null);
        setGuestNotice('cleared');
        setUser(null);
        navigateToWelcomeRoot();
      } catch (err) {
        if (cancelled || dispatchedClearSeqRef.current !== myClearSeq) return;
        // Distinguish explicit server refusal confirming content is still retained (503 GUEST_END_FAILED)
        // from unknown/dropped responses where the server may have already cleared the session (P2-3).
        const isConfirmedRetained =
          err instanceof ApiHttpError &&
          err.status === 503 &&
          err.errorCode === 'GUEST_END_FAILED';
        setClearGuestErrorKind(isConfirmedRetained ? 'confirmed_retained' : 'unknown_status');
        setClearGuestError(err instanceof Error ? err.message : 'GUEST_END_FAILED');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [clearingGuest, clearAttemptSeq]);

  const scheduleGuestExit = useCallback(async () => {
    setClearGuestError(null);
    setClearGuestErrorKind(null);
    setClearingGuest(true);
    setClearAttemptSeq((n) => n + 1);
  }, []);

  const requestGuestExit = useCallback(() => scheduleGuestExit(), [scheduleGuestExit]);
  const retryGuestExit = useCallback(() => scheduleGuestExit(), [scheduleGuestExit]);

  const cancelGuestExit = useCallback(() => {
    dispatchedClearSeqRef.current = 0;
    setClearingGuest(false);
    setClearGuestError(null);
    setClearGuestErrorKind(null);
  }, []);

  const dismissGuestNotice = useCallback(() => {
    setGuestNotice(null);
    setGuestErrorCode(null);
    setGuestErrorMessage(null);
  }, []);

  const signOut = useCallback(async () => {
    if (isGuestRef.current || guestTokenRef.current) {
      await scheduleGuestExit();
      return;
    }
    const auth = firebaseAuthRef.current;
    const mySeq = ++authOpSeqRef.current;
    sessionSyncAbortRef.current?.abort();
    const logoutController = new AbortController();
    sessionSyncAbortRef.current = logoutController;
    lastUidRef.current = null;
    setPdfPreviewAuthTransitioning(true);
    setApiAuthTokenProvider(null);
    try {
      await logoutCloudAuthSession({ signal: logoutController.signal }).catch(() => {});
      if (authOpSeqRef.current !== mySeq || !auth) return;
      const mod = firebaseAuthModRef.current ?? (await import('firebase/auth'));
      await mod.signOut(auth as Parameters<typeof mod.signOut>[0]);
    } finally {
      if (authOpSeqRef.current === mySeq) {
        setUser(null);
        setPdfPreviewAuthTransitioning(false);
      }
    }
  }, [scheduleGuestExit]);

  const value = useMemo<CloudAuthContextValue>(
    () => ({
      ready,
      enabled,
      user,
      isGuest,
      guestEntryEnabled,
      guestInfo,
      guestNotice,
      guestErrorCode,
      guestErrorMessage,
      configError,
      guestRestoreError,
      retryingAuth,
      authError,
      signingIn,
      startingGuest,
      clearingGuest,
      clearGuestError,
      clearGuestErrorKind,
      popupBlockedOrEmbedded,
      signInWithGoogle,
      startGuest,
      requestGuestExit,
      retryGuestExit,
      retryConfigLoad,
      retryGuestRestore,
      cancelGuestExit,
      dismissGuestNotice,
      signOut,
    }),
    [
      ready, enabled, user, isGuest, guestEntryEnabled, guestInfo, guestNotice,
      guestErrorCode, guestErrorMessage, configError, guestRestoreError, retryingAuth,
      authError, signingIn, startingGuest, clearingGuest, clearGuestError, clearGuestErrorKind,
      popupBlockedOrEmbedded, signInWithGoogle, startGuest, requestGuestExit, retryGuestExit,
      retryConfigLoad, retryGuestRestore, cancelGuestExit, dismissGuestNotice, signOut,
    ],
  );
  return <CloudAuthContext.Provider value={value}>{children}</CloudAuthContext.Provider>;
};

export const CloudAuthGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    ready,
    enabled,
    user,
    guestEntryEnabled,
    guestNotice,
    guestErrorCode,
    guestErrorMessage,
    configError,
    guestRestoreError,
    retryingAuth,
    authError,
    signingIn,
    startingGuest,
    clearingGuest,
    clearGuestError,
    clearGuestErrorKind,
    popupBlockedOrEmbedded,
    signInWithGoogle,
    startGuest,
    retryGuestExit,
    retryConfigLoad,
    retryGuestRestore,
    cancelGuestExit,
  } = useCloudAuth();

  if (!ready) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)] flex items-center justify-center p-6">
        <div className="inline-flex items-center gap-2 text-[13.5px] text-[var(--ink-secondary)]">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>Loading FieldNotes…</span>
        </div>
      </div>
    );
  }

  if (clearingGuest) {
    return (
      <GuestClearingScreen
        error={clearGuestError}
        errorKind={clearGuestErrorKind}
        onRetry={() => void retryGuestExit()}
        onReturnToWorkspace={cancelGuestExit}
      />
    );
  }

  if (configError) {
    return (
      <AuthRetryGateScreen
        mode="config_unavailable"
        retrying={retryingAuth}
        onRetry={retryConfigLoad}
      />
    );
  }

  if (guestRestoreError) {
    return (
      <AuthRetryGateScreen
        mode="guest_restore_unavailable"
        retrying={retryingAuth}
        onRetry={() => void retryGuestRestore()}
      />
    );
  }

  if (!enabled || user) return <>{children}</>;

  return (
    <WelcomeGate
      guestEntryEnabled={guestEntryEnabled}
      signingIn={signingIn}
      startingGuest={startingGuest}
      popupBlockedOrEmbedded={popupBlockedOrEmbedded}
      authError={authError}
      guestNotice={guestNotice}
      guestErrorCode={guestErrorCode}
      guestErrorMessage={guestErrorMessage}
      standaloneAuthUrl={getStandaloneAuthUrl()}
      onSignInWithGoogle={() => void signInWithGoogle()}
      onStartGuest={() => void startGuest()}
    />
  );
};
